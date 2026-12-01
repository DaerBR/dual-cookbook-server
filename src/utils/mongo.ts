import mongoose from 'mongoose';

export const isValidObjectId = (id: unknown): id is string => typeof id === 'string' && mongoose.isValidObjectId(id);
