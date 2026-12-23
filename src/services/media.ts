import mongoose from 'mongoose';
import sharp from 'sharp';
import { Readable } from 'node:stream';
import { config } from '../config';
import { AppError } from '../utils/errors';

function bucket() {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Database not connected');
  return new mongoose.mongo.GridFSBucket(db, { bucketName: 'media' });
}

/** Resize + convert to WebP and store in MongoDB GridFS (no external storage needed). */
export async function saveImage(buffer: Buffer, filename = 'image'): Promise<{ id: string; url: string }> {
  let out: Buffer;
  try {
    out = await sharp(buffer, { failOn: 'none' })
      .rotate()
      .resize({ width: 1600, withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
  } catch {
    throw new AppError(400, 'VALIDATION_ERROR', 'That file is not a valid picture. Please use JPG, PNG or WebP.');
  }
  const id = await new Promise<mongoose.mongo.ObjectId>((resolve, reject) => {
    const up = bucket().openUploadStream(filename.replace(/\.[^.]+$/, '') + '.webp', {
      metadata: { contentType: 'image/webp' },
    });
    up.on('error', reject);
    up.on('finish', () => resolve(up.id as mongoose.mongo.ObjectId));
    Readable.from(out).pipe(up);
  });
  return { id: String(id), url: `${config.PUBLIC_URL.replace(/\/$/, '')}/media/${id}` };
}

export async function streamImage(id: string) {
  if (!/^[a-f0-9]{24}$/.test(id)) return null;
  const oid = new mongoose.mongo.ObjectId(id);
  const files = await bucket().find({ _id: oid }).limit(1).toArray();
  if (!files.length) return null;
  return { stream: bucket().openDownloadStream(oid), length: files[0].length };
}

function clinicalBucket() {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Database not connected');
  return new mongoose.mongo.GridFSBucket(db, { bucketName: 'clinical_files' });
}

/**
 * Store a patient clinical document (PDF or image) in a private GridFS bucket.
 * Never exposed on the public /media route — always streamed through an auth-checked endpoint.
 */
export async function savePrivateDocument(
  buffer: Buffer,
  filename = 'document',
  mimeType = 'application/octet-stream',
): Promise<{ mediaId: string; fileName: string; mimeType: string; sizeBytes: number }> {
  let out: Buffer;
  let finalMime = mimeType;
  let finalName = filename.replace(/[^\w.\-() ]+/g, '_').slice(0, 120) || 'document';

  if (mimeType === 'application/pdf') {
    if (buffer.length < 5 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new AppError(400, 'VALIDATION_ERROR', 'That file is not a valid PDF document.');
    }
    out = buffer;
    if (!finalName.toLowerCase().endsWith('.pdf')) finalName += '.pdf';
  } else if (/^image\/(jpeg|jpg|png|webp)$/.test(mimeType)) {
    try {
      out = await sharp(buffer, { failOn: 'none' })
        .rotate()
        .resize({ width: 2000, withoutEnlargement: true })
        .webp({ quality: 85 })
        .toBuffer();
      finalMime = 'image/webp';
      finalName = finalName.replace(/\.[^.]+$/, '') + '.webp';
    } catch {
      throw new AppError(400, 'VALIDATION_ERROR', 'That file is not a valid picture. Please use JPG, PNG, WebP or PDF.');
    }
  } else {
    throw new AppError(400, 'VALIDATION_ERROR', 'Please upload a PDF or image (JPG, PNG, WebP).');
  }

  const id = await new Promise<mongoose.mongo.ObjectId>((resolve, reject) => {
    const up = clinicalBucket().openUploadStream(finalName, {
      metadata: { contentType: finalMime },
    });
    up.on('error', reject);
    up.on('finish', () => resolve(up.id as mongoose.mongo.ObjectId));
    Readable.from(out).pipe(up);
  });

  return {
    mediaId: String(id),
    fileName: finalName,
    mimeType: finalMime,
    sizeBytes: out.length,
  };
}

export async function streamPrivateDocument(id: string) {
  if (!/^[a-f0-9]{24}$/.test(id)) return null;
  const oid = new mongoose.mongo.ObjectId(id);
  const files = await clinicalBucket().find({ _id: oid }).limit(1).toArray();
  if (!files.length) return null;
  const meta = (files[0].metadata ?? {}) as { contentType?: string };
  return {
    stream: clinicalBucket().openDownloadStream(oid),
    length: files[0].length,
    fileName: files[0].filename || 'document',
    contentType: meta.contentType || 'application/octet-stream',
  };
}

export async function deletePrivateDocument(id: string) {
  if (!/^[a-f0-9]{24}$/.test(id)) return;
  try {
    await clinicalBucket().delete(new mongoose.mongo.ObjectId(id));
  } catch {
    /* ignore missing file */
  }
}

const MAX_AI_DOC_BYTES = 10 * 1024 * 1024;

export async function readPrivateDocumentBuffer(id: string): Promise<{
  buffer: Buffer;
  contentType: string;
  fileName: string;
} | null> {
  const found = await streamPrivateDocument(id);
  if (!found) return null;
  if (found.length > MAX_AI_DOC_BYTES) {
    throw new AppError(400, 'FILE_TOO_LARGE', 'This file is too large for AI analysis (max 10 MB).');
  }
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    found.stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    found.stream.on('error', reject);
    found.stream.on('end', () => resolve());
  });
  return {
    buffer: Buffer.concat(chunks),
    contentType: found.contentType,
    fileName: found.fileName,
  };
}
