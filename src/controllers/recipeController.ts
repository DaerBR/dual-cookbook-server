import type { Request, Response } from 'express';
import { Recipe } from '../models/Recipe';
import { Category } from '../models/Category';
import { buildPaginationMeta, parsePagination } from '../utils/pagination';
import { isValidObjectId } from '../utils/mongo';
import {
  escapeRegex,
  parseRecipeCategories,
  parseRecipeImageUpload,
  parseRecipeIngredients,
  parseRecipeSteps,
} from './utils';
import { destroyImageByPublicId, uploadRecipeImage } from '../services/cloudinaryRecipeImage';
import { jsonError } from '../utils/jsonError';
import { renameMongoIdsForClient } from '../utils/renameMongoIdsForClient';
import { findRecipeParser, supportedSourceNames } from '../services/recipeImport/parsers';
import { cleanDraft } from '../services/recipeImport/cleanText';
import { getUntestedCategoryId } from '../config/untestedCategory';

export const createRecipe = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    jsonError(res, 401, 'Unauthorized');

    return;
  }

  const body = req.body as Record<string, unknown>;
  const recipeTitle = body.recipeTitle;

  if (typeof recipeTitle !== 'string' || !recipeTitle.trim()) {
    jsonError(res, 400, 'Recipe title is required');

    return;
  }

  const categoriesResult = parseRecipeCategories(body.categories);

  if (!categoriesResult.ok) {
    jsonError(res, 400, categoriesResult.error);

    return;
  }
  const categoryIds = categoriesResult.value;
  const foundCount = await Category.countDocuments({ _id: { $in: categoryIds } });

  if (foundCount !== categoryIds.length) {
    jsonError(res, 400, 'One or more categories do not exist');

    return;
  }

  const ingredientsResult = parseRecipeIngredients(body.ingredients);

  if (!ingredientsResult.ok) {
    jsonError(res, 400, ingredientsResult.error);

    return;
  }
  const stepsResult = parseRecipeSteps(body.steps);

  if (!stepsResult.ok) {
    jsonError(res, 400, stepsResult.error);

    return;
  }

  const sourceUrlRaw = body.sourceUrl;
  const sourceUrl = typeof sourceUrlRaw === 'string' && sourceUrlRaw.trim() ? sourceUrlRaw.trim() : undefined;

  const doc = await Recipe.create({
    recipeTitle: recipeTitle.trim(),
    categories: categoryIds,
    description: typeof body.description === 'string' ? body.description.trim() : undefined,
    ingredients: ingredientsResult.value,
    steps: stepsResult.value,
    createdBy: req.user.id,
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
  });

  const rawRecipeImage = body.recipeImage;

  if (rawRecipeImage !== undefined && rawRecipeImage !== null) {
    const imageParsed = parseRecipeImageUpload(rawRecipeImage);

    if (!imageParsed.ok) {
      await Recipe.findByIdAndDelete(doc._id);
      jsonError(res, 400, imageParsed.error);

      return;
    }

    try {
      const uploaded = await uploadRecipeImage(String(doc._id), imageParsed.data.dataUri);
      doc.recipeImage = { publicId: uploaded.publicId, secureUrl: uploaded.secureUrl };
      await doc.save();
    } catch (err) {
      console.error(err);
      await Recipe.findByIdAndDelete(doc._id);
      jsonError(res, 502, 'Image upload failed');

      return;
    }
  }

  res.status(201).json(doc);
};

export const updateRecipe = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    jsonError(res, 400, 'Invalid recipe id');

    return;
  }

  const existing = await Recipe.findById(id);

  if (!existing) {
    jsonError(res, 404, 'Recipe not found');

    return;
  }

  const body = req.body as Record<string, unknown>;
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  let previousImagePublicId: string | undefined;
  let orphanNewImagePublicId: string | undefined;

  if (body.recipeTitle !== undefined) {
    if (typeof body.recipeTitle !== 'string' || !body.recipeTitle.trim()) {
      jsonError(res, 400, 'recipeTitle must be a non-empty string');

      return;
    }
    $set.recipeTitle = body.recipeTitle.trim();
  }

  if (body.categories !== undefined) {
    const categoriesResult = parseRecipeCategories(body.categories);

    if (!categoriesResult.ok) {
      jsonError(res, 400, categoriesResult.error);

      return;
    }
    const categoryIds = categoriesResult.value;
    const foundCount = await Category.countDocuments({ _id: { $in: categoryIds } });

    if (foundCount !== categoryIds.length) {
      jsonError(res, 400, 'One or more categories do not exist');

      return;
    }
    $set.categories = categoryIds;
  }

  if (body.description !== undefined) {
    $set.description = typeof body.description === 'string' ? body.description.trim() : '';
  }

  if (body.sourceUrl !== undefined) {
    if (body.sourceUrl === null) {
      $unset.sourceUrl = '';
    } else if (typeof body.sourceUrl === 'string') {
      const trimmed = body.sourceUrl.trim();

      if (trimmed === '') {
        $unset.sourceUrl = '';
      } else {
        $set.sourceUrl = trimmed;
      }
    } else {
      jsonError(res, 400, 'sourceUrl must be a string or null');

      return;
    }
  }

  if (body.steps !== undefined) {
    const stepsResult = parseRecipeSteps(body.steps);

    if (!stepsResult.ok) {
      jsonError(res, 400, stepsResult.error);

      return;
    }
    $set.steps = stepsResult.value;
  }

  if (body.ingredients !== undefined) {
    const ingredientsResult = parseRecipeIngredients(body.ingredients);

    if (!ingredientsResult.ok) {
      jsonError(res, 400, ingredientsResult.error);

      return;
    }
    $set.ingredients = ingredientsResult.value;
  }

  if (body.recipeImage !== undefined && body.recipeImage !== null) {
    if (body.recipeImage === false) {
      if (existing.recipeImage?.publicId) {
        previousImagePublicId = existing.recipeImage.publicId;
      }
      $unset.recipeImage = '';
    } else {
      previousImagePublicId = existing.recipeImage?.publicId;
      const imageParsed = parseRecipeImageUpload(body.recipeImage);

      if (!imageParsed.ok) {
        jsonError(res, 400, imageParsed.error);

        return;
      }

      try {
        const uploaded = await uploadRecipeImage(id, imageParsed.data.dataUri);
        orphanNewImagePublicId = uploaded.publicId;
        $set.recipeImage = { publicId: uploaded.publicId, secureUrl: uploaded.secureUrl };
      } catch (err) {
        console.error(err);
        jsonError(res, 502, 'Image upload failed');

        return;
      }
    }
  }

  if (Object.keys($set).length === 0 && Object.keys($unset).length === 0) {
    jsonError(res, 400, 'No valid fields to update');

    return;
  }

  $set.updatedAt = new Date();

  const mongoUpdate: Record<string, unknown> = { $set };

  if (Object.keys($unset).length > 0) {
    mongoUpdate.$unset = $unset;
  }

  const doc = await Recipe.findByIdAndUpdate(id, mongoUpdate, { new: true, runValidators: true });

  if (!doc) {
    if (orphanNewImagePublicId) {
      void destroyImageByPublicId(orphanNewImagePublicId);
    }
    jsonError(res, 404, 'Recipe not found');

    return;
  }

  if (previousImagePublicId) {
    void destroyImageByPublicId(previousImagePublicId);
  }

  res.json(doc);
};

export const deleteRecipe = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    jsonError(res, 400, 'Invalid recipe id');

    return;
  }
  const existing = await Recipe.findById(id).lean();

  if (!existing) {
    jsonError(res, 404, 'Recipe not found');

    return;
  }
  await Recipe.findByIdAndDelete(id);
  const imagePublicId = existing.recipeImage?.publicId;

  if (imagePublicId) {
    void destroyImageByPublicId(imagePublicId);
  }
  res.status(204).send();
};

export const getRecipeById = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;

  // A malformed id can't match any recipe, so it's "not found" (404) rather than a bad request (400):
  // the client redirects 404s to its not-found page, e.g. for a mistyped /recipe/<id> URL.
  if (!isValidObjectId(id)) {
    jsonError(res, 404, 'Recipe not found');

    return;
  }
  const doc = await Recipe.findById(id).populate('categories', 'name').populate('createdBy', 'displayName email');

  if (!doc) {
    jsonError(res, 404, 'Recipe not found');

    return;
  }
  res.json(doc);
};

export const listRecipesTable = async (req: Request, res: Response): Promise<void> => {
  const { page, limit, skip } = parsePagination(req.query);
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const categoriesQueryRaw = req.query.categories;
  const categoryIdsFromQuery =
    typeof categoriesQueryRaw === 'string' && categoriesQueryRaw.trim()
      ? [
          ...new Set(
            categoriesQueryRaw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ]
      : [];

  const orderRaw = typeof req.query.order === 'string' ? req.query.order.trim().toLowerCase() : '';
  let updatedAtSort: 1 | -1 = -1;

  if (orderRaw === '' || orderRaw === 'desc') {
    updatedAtSort = -1;
  } else if (orderRaw === 'asc') {
    updatedAtSort = 1;
  } else {
    jsonError(res, 400, 'order must be asc or desc');

    return;
  }

  const recipeAuthorRaw = typeof req.query.recipeAuthor === 'string' ? req.query.recipeAuthor.trim() : '';

  const filter: Record<string, unknown> = {};

  if (search) {
    filter.recipeTitle = { $regex: escapeRegex(search), $options: 'i' };
  }

  // A malformed category id can't match any category, so it's "not found" (404) rather than a bad request (400):
  // the client redirects 404s to its not-found page, e.g. for a mistyped /category/<id> URL.
  for (const cid of categoryIdsFromQuery) {
    if (!isValidObjectId(cid)) {
      jsonError(res, 404, 'Category not found');

      return;
    }
  }

  const untestedCategoryId = getUntestedCategoryId();

  // "Not tested yet" recipes are only listed when that category is explicitly requested.
  // On an array field, `$ne` matches documents whose array does NOT contain the value.
  const categoriesFilter: Record<string, unknown> = categoryIdsFromQuery.includes(untestedCategoryId)
    ? {}
    : { $ne: untestedCategoryId };

  if (categoryIdsFromQuery.length > 0) {
    categoriesFilter.$in = categoryIdsFromQuery;
  }
  filter.categories = categoriesFilter;

  if (recipeAuthorRaw) {
    if (!isValidObjectId(recipeAuthorRaw)) {
      jsonError(res, 400, 'recipeAuthor must be a valid user id');

      return;
    }
    filter.createdBy = recipeAuthorRaw;
  }

  const [total, rows] = await Promise.all([
    Recipe.countDocuments(filter),
    Recipe.find(filter)
      .select('_id recipeTitle categories description recipeImage createdAt updatedAt')
      .populate('categories', 'name')
      .sort({ updatedAt: updatedAtSort })
      .skip(skip)
      .limit(limit)
      .lean(),
  ]);

  res.json({
    data: renameMongoIdsForClient(rows),
    pagination: buildPaginationMeta(page, limit, total),
  });
};

export const importRecipeDraft = async (req: Request, res: Response): Promise<void> => {
  const body = req.body as Record<string, unknown>;
  const { url } = body;

  const trimmedUrl = typeof url === 'string' ? url.trim() : '';

  if (!trimmedUrl) {
    jsonError(res, 400, 'URL is required');

    return;
  }

  if (!URL.canParse(trimmedUrl)) {
    jsonError(res, 400, 'Provided URL is not valid');

    return;
  }

  const parsedUrl = new URL(trimmedUrl);

  if (parsedUrl.protocol !== 'https:') {
    jsonError(res, 400, 'Only https URLs are supported');

    return;
  }

  const parser = findRecipeParser(parsedUrl);

  if (!parser) {
    jsonError(res, 400, `Unsupported site. Supported: ${supportedSourceNames.join(', ')}`);

    return;
  }

  const draft = await parser.parse(parsedUrl);

  res.json(cleanDraft(draft));
};
