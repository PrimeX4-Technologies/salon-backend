import mongoose, { type ClientSession, type Model } from "mongoose";

import { ApiError } from "./ApiError.js";

export const withTransaction = async <T>(
  operation: (session: ClientSession) => Promise<T>,
): Promise<T> => {
  // Mongoose owns the fresh session, transaction retries, commit/abort and cleanup.
  // Await each operation on this session; parallel commands can race transaction
  // start. Never replay a failed transaction as non-atomic writes, even locally.
  return mongoose.connection.transaction(operation, {
    readPreference: "primary",
    readConcern: { level: "snapshot" },
    writeConcern: { w: "majority" },
  });
};

export const findByIdOrThrow = async <T>(
  model: Model<T>,
  id: string,
  resourceName: string,
  session?: ClientSession,
): Promise<mongoose.HydratedDocument<T>> => {
  const document = await model.findById(id).session(session ?? null);
  if (!document) throw ApiError.notFound(`${resourceName} was not found`);
  return document;
};
