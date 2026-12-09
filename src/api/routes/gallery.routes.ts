import { Router } from "express";

import * as controller from "../controllers/gallery.controller.js";
import { authenticate } from "../middlewares/auth.middleware.js";
import { authorizeRoles, requirePermissions } from "../middlewares/role.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  adminGalleryListSchema,
  galleryBulkCreateSchema,
  galleryImageIdParamsSchema,
  galleryImageInputSchema,
  galleryImageUpdateSchema,
  publicGalleryListSchema,
} from "../../validation/gallery.schemas.js";

export const publicGalleryRouter = Router();
publicGalleryRouter.get("/", validate({ query: publicGalleryListSchema }), controller.listPublicGallery);
publicGalleryRouter.get("/:imageId", validate({ params: galleryImageIdParamsSchema }), controller.getPublicGalleryImage);

export const adminGalleryRouter = Router();
adminGalleryRouter.use(authenticate, authorizeRoles("admin"), requirePermissions("manage_catalog"));
adminGalleryRouter.get("/", validate({ query: adminGalleryListSchema }), controller.listAdminGallery);
adminGalleryRouter.post("/", validate({ body: galleryImageInputSchema }), controller.createGalleryImage);
adminGalleryRouter.post("/bulk", validate({ body: galleryBulkCreateSchema }), controller.createGalleryImagesBulk);
adminGalleryRouter.get("/:imageId", validate({ params: galleryImageIdParamsSchema }), controller.getAdminGalleryImage);
adminGalleryRouter.patch("/:imageId", validate({ params: galleryImageIdParamsSchema, body: galleryImageUpdateSchema }), controller.updateGalleryImage);
adminGalleryRouter.delete("/:imageId", validate({ params: galleryImageIdParamsSchema }), controller.deleteGalleryImage);
