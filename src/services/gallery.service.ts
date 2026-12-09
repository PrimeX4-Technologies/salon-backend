import type { ClientSession, QueryFilter } from "mongoose";

import GalleryImage, { type IGalleryImage } from "../models/gallery/GalleryImage.js";
import { ApiError } from "../utils/ApiError.js";
import { withTransaction } from "../utils/database.js";
import { buildPaginationMeta, escapeRegExp } from "../utils/pagination.js";
import type { GalleryImageInput, GalleryImageUpdate, GalleryListQuery } from "../validation/gallery.schemas.js";
import { recordAudit, type AuditActorContext } from "./audit.service.js";

type GalleryAuditContext = AuditActorContext & { actorUserId: NonNullable<AuditActorContext["actorUserId"]> };

const toDocumentInput = (input: GalleryImageInput | GalleryImageUpdate) =>
  Object.fromEntries(Object.entries(input).map(([key, value]) => [key, value === null ? undefined : value]));

const findImage = async (imageId: string, session?: ClientSession) => {
  const image = await GalleryImage.findById(imageId).session(session ?? null);
  if (!image) throw ApiError.notFound("Gallery image was not found", "GALLERY_IMAGE_NOT_FOUND");
  return image;
};

export const galleryService = {
  async list(query: GalleryListQuery, publicOnly = false) {
    const filter: QueryFilter<IGalleryImage> = {};
    if (publicOnly) filter.isPublished = true;
    else if (query.isPublished !== undefined) filter.isPublished = query.isPublished;
    if (query.tag) filter.tags = query.tag;
    if (query.search) {
      const search = new RegExp(escapeRegExp(query.search), "i");
      filter.$or = [{ title: search }, { altText: search }, { description: search }, { tags: search }];
    }

    const [items, total] = await Promise.all([
      GalleryImage.find(filter)
        .select(publicOnly ? "-createdByUserId -__v" : "-__v")
        .sort({ sortOrder: 1, createdAt: -1, _id: -1 })
        .skip((query.page - 1) * query.limit)
        .limit(query.limit)
        .lean(),
      GalleryImage.countDocuments(filter),
    ]);
    return { items, pagination: buildPaginationMeta(total, query) };
  },

  async get(imageId: string, publicOnly = false) {
    const image = await GalleryImage.findOne({
      _id: imageId,
      ...(publicOnly ? { isPublished: true } : {}),
    }).select(publicOnly ? "-createdByUserId -__v" : "-__v").lean();
    if (!image) throw ApiError.notFound("Gallery image was not found", "GALLERY_IMAGE_NOT_FOUND");
    return image;
  },

  async create(input: GalleryImageInput, context: GalleryAuditContext) {
    return withTransaction(async (session) => {
      const image = new GalleryImage({ ...toDocumentInput(input), createdByUserId: context.actorUserId });
      await image.save({ session });
      await recordAudit({
        context, action: "gallery.image.created", entityType: "GalleryImage", entityId: image._id,
        changes: { imageUrl: image.imageUrl, isPublished: image.isPublished },
      }, session);
      return image;
    });
  },

  async createBulk(inputs: GalleryImageInput[], context: GalleryAuditContext) {
    const urls = inputs.map((image) => image.imageUrl);
    return withTransaction(async (session) => {
      const existing = await GalleryImage.exists({ imageUrl: { $in: urls } }).session(session);
      if (existing) throw ApiError.conflict("One or more gallery image URLs already exist", "GALLERY_IMAGE_URL_EXISTS");
      const images = await GalleryImage.insertMany(
        inputs.map((input) => ({ ...toDocumentInput(input), createdByUserId: context.actorUserId })),
        { session, ordered: true },
      );
      await recordAudit({
        context, action: "gallery.images.bulk_created", entityType: "GalleryImage",
        changes: { count: images.length, imageIds: images.map((image) => image._id.toString()) },
      }, session);
      return images;
    });
  },

  async update(imageId: string, input: GalleryImageUpdate, context: GalleryAuditContext) {
    return withTransaction(async (session) => {
      const image = await findImage(imageId, session);
      const before = { imageUrl: image.imageUrl, isPublished: image.isPublished };
      image.set(toDocumentInput(input));
      await image.save({ session });
      await recordAudit({
        context, action: "gallery.image.updated", entityType: "GalleryImage", entityId: image._id,
        changes: { fields: Object.keys(input), before, after: { imageUrl: image.imageUrl, isPublished: image.isPublished } },
      }, session);
      return image;
    });
  },

  async remove(imageId: string, context: GalleryAuditContext) {
    await withTransaction(async (session) => {
      const image = await findImage(imageId, session);
      await image.deleteOne({ session });
      await recordAudit({
        context, action: "gallery.image.deleted", entityType: "GalleryImage", entityId: image._id,
        changes: { imageUrl: image.imageUrl },
      }, session);
    });
  },
};
