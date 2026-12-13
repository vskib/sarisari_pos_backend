import { AppError } from './errors.js';

/** Looks inside the file: the browser's word for what it uploaded is not enough. */
export function isPhoto(bytes) {
  const text = Buffer.from(bytes).subarray(0, 12).toString('latin1');
  return text.startsWith('\xff\xd8\xff')                                     // JPG
    || text.startsWith('\x89PNG\r\n\x1a\n')
    || (text.startsWith('RIFF') && text.slice(8) === 'WEBP');
}

/** Photos go from the browser straight to storage, so they are checked here before a product may use one. */
export async function checkPhoto(photos, path) {
  const bytes = await photos.read(path);
  if (!bytes || !isPhoto(bytes)) throw new AppError(400, 'INVALID_PHOTO', 'That file is not a JPG, PNG, or WebP photo. Choose another photo.');
}
