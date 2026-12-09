import type { Request, Response } from "express";

import type { AuditActorContext } from "../../services/audit.service.js";
import { galleryService } from "../../services/gallery.service.js";
import { ApiError } from "../../utils/ApiError.js";
import { catchAsync } from "../../utils/catchAsync.js";
import { sendCreated, sendNoContent, sendPaginated, sendSuccess } from "../../utils/httpResponse.js";
import type { GalleryImageInput, GalleryImageUpdate, GalleryListQuery } from "../../validation/gallery.schemas.js";
import { getAuditContext, getValidatedParam } from "./request-audit-context.js";

const adminContext = (req: Request, res: Response): AuditActorContext & { actorUserId: string } => {
  if (!req.auth) throw ApiError.unauthorized();
  if (req.auth.role !== "admin") throw ApiError.forbidden("Only admins can manage gallery images");
  return { ...getAuditContext(req, res), actorUserId: req.auth.userId };
};

export const listPublicGallery = catchAsync(async (req, res) => {
  const result = await galleryService.list(req.query as unknown as GalleryListQuery, true);
  sendPaginated(res, result.items, result.pagination);
});

export const getPublicGalleryImage = catchAsync(async (req, res) =>
  sendSuccess(res, await galleryService.get(getValidatedParam(req, "imageId"), true)));

export const listAdminGallery = catchAsync(async (req, res) => {
  const result = await galleryService.list(req.query as unknown as GalleryListQuery);
  sendPaginated(res, result.items, result.pagination);
});

export const getAdminGalleryImage = catchAsync(async (req, res) =>
  sendSuccess(res, await galleryService.get(getValidatedParam(req, "imageId"))));

export const createGalleryImage = catchAsync(async (req, res) =>
  sendCreated(res, await galleryService.create(req.body as GalleryImageInput, adminContext(req, res))));

export const createGalleryImagesBulk = catchAsync(async (req, res) =>
  sendCreated(res, await galleryService.createBulk(
    (req.body as { images: GalleryImageInput[] }).images,
    adminContext(req, res),
  )));

export const updateGalleryImage = catchAsync(async (req, res) =>
  sendSuccess(res, await galleryService.update(
    getValidatedParam(req, "imageId"), req.body as GalleryImageUpdate, adminContext(req, res),
  )));

export const deleteGalleryImage = catchAsync(async (req, res) => {
  await galleryService.remove(getValidatedParam(req, "imageId"), adminContext(req, res));
  sendNoContent(res);
});
