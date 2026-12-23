import mongoose from 'mongoose';
import { config, isProd } from './config';
import { allModels, User } from './models';
import { logger } from './utils/logger';

let memoryServer: { stop: () => Promise<unknown>; getUri: () => string } | null = null;

async function migrateLegacyUserIndexes() {
  try {
    const indexes = await User.collection.indexes();
    const legacyPhoneIdx = indexes.find(
      (idx) => idx.name === 'phone_1' && !idx.partialFilterExpression,
    );
    if (legacyPhoneIdx) {
      logger.info('Dropping legacy non-partial users.phone_1 index before creating partial unique index');
      await User.collection.dropIndex('phone_1');
    }
  } catch {
    // Collection may not exist yet on a fresh DB.
  }
}

export async function connectDb(uri = config.MONGODB_URI) {
  if (mongoose.connection.readyState === 1) return;
  let target = uri;
  if (uri === 'memory') {
    if (isProd) throw new Error('In-memory MongoDB is not allowed in production.');
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    const srv = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
    memoryServer = srv;
    target = srv.getUri();
    logger.info('Using in-memory MongoDB for development/testing');
  }
  await mongoose.connect(target);
  await migrateLegacyUserIndexes();
  await Promise.all(allModels.map((m) => m.createIndexes()));
}

export async function disconnectDb() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (memoryServer) {
    await memoryServer.stop();
    memoryServer = null;
  }
}
