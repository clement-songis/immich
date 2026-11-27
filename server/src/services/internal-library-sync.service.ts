import { Injectable } from '@nestjs/common';
import { Stats } from 'node:fs';
import { basename, relative, sep } from 'node:path';
import { ASSET_VISIBILITY_DEPENDENT_PATHS } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  AssetStatus,
  AssetVisibility,
  ChecksumAlgorithm,
  DatabaseLock,
  ImmichWorker,
  JobName,
  JobStatus,
  QueueName,
  StorageFolder,
} from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { Resource } from 'src/resource-paths.js';
import { BaseService } from 'src/services/base.service.js';
import type { JobOf } from 'src/types.js';
import { isAssetChecksumConstraint } from 'src/utils/database.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { handlePromiseError } from 'src/utils/misc.js';

type SyncedAsset = NonNullable<Awaited<ReturnType<AssetRepository['getInternalByOriginalPath']>>>;

export const INTERNAL_LIBRARY_MOVE_GRACE_PERIOD_MS = 30_000;

@Injectable()
export class InternalLibrarySyncService extends BaseService {
  private lock = false;
  private stopWatcher?: () => Promise<void>;
  private owners = new Map<string, string>();

  @OnEvent({ name: 'ConfigInit', workers: [ImmichWorker.Microservices] })
  async onConfigInit({ newConfig }: ArgOf<'ConfigInit'>) {
    this.lock = await this.databaseRepository.tryLock(DatabaseLock.InternalLibrarySync);
    if (this.lock && newConfig.library.internalSync.enabled) {
      await this.startWatching();
    }
  }

  @OnEvent({ name: 'ConfigUpdate', server: true })
  async onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>) {
    if (!this.lock || newConfig.library.internalSync.enabled === !!this.stopWatcher) {
      return;
    }

    await (newConfig.library.internalSync.enabled ? this.startWatching() : this.stopWatching());
  }

  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    await this.stopWatching();
  }

  private async startWatching() {
    const root = StorageCore.getBaseFolder(StorageFolder.Library);
    const matcher = this.storageRepository.createMatcher({
      pathsToCrawl: [root],
      exclusionPatterns: [],
      includeHidden: false,
      extensions: mimeTypes.getSupportedFileExtensions(),
    });

    const queue = (path: string, delay?: number) => {
      if (matcher.includes(path)) {
        handlePromiseError(
          this.jobRepository.queue({ name: JobName.InternalLibrarySyncFiles, data: { paths: [path], delay } }),
          this.logger,
        );
      }
    };

    let resolveReady: () => void;
    const ready = new Promise<void>((resolve) => (resolveReady = resolve));
    this.stopWatcher = this.storageRepository.watch(
      [root],
      {
        usePolling: false,
        ignoreInitial: true,
        awaitWriteFinish: { stabilityThreshold: 5000, pollInterval: 1000 },
      },
      {
        onReady: () => resolveReady(),
        onAdd: (path) => queue(path),
        onChange: (path) => queue(path),
        onUnlink: (path) => queue(path, INTERNAL_LIBRARY_MOVE_GRACE_PERIOD_MS),
        onError: (error) => this.logger.error(`Internal library watcher encountered error: ${error}`),
      },
    );
    await ready;

    this.logger.log(`Watching the internal library at ${root}`);
    await this.jobRepository.queue({ name: JobName.InternalLibrarySync });
  }

  private async stopWatching() {
    if (!this.stopWatcher) {
      return;
    }

    await this.stopWatcher();
    this.stopWatcher = undefined;
  }

  @OnJob({ name: JobName.InternalLibrarySyncFiles, queue: QueueName.Library })
  async handleSyncFiles({ paths }: JobOf<JobName.InternalLibrarySyncFiles>): Promise<JobStatus> {
    for (const path of paths) {
      await this.trySyncFile(path);
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.InternalLibrarySync, queue: QueueName.Library })
  async handleSync(): Promise<JobStatus> {
    const { library } = await this.getConfig({ withCache: true });
    if (!library.internalSync.enabled) {
      return JobStatus.Skipped;
    }

    const root = StorageCore.getBaseFolder(StorageFolder.Library);
    this.logger.log(`Syncing the internal library with ${root}`);
    await this.refreshOwners();

    const known = new Map<string, { status: AssetStatus; fileModifiedAt: Date }>();
    for await (const { originalPath, status, fileModifiedAt } of this.assetRepository.streamInternalUnderPath(root)) {
      known.set(originalPath, { status, fileModifiedAt });
    }

    const batches = this.storageRepository.walkOrdered({
      pathsToCrawl: [root],
      includeHidden: false,
      exclusionPatterns: [],
    });
    for await (const { files, modified } of batches) {
      for (const [index, path] of files.entries()) {
        const asset = known.get(path);
        known.delete(path);
        if (!asset || asset.status === AssetStatus.Trashed || asset.fileModifiedAt.valueOf() !== modified[index]) {
          await this.trySyncFile(path);
        }
      }
    }

    for (const [path, { status }] of known) {
      if (status === AssetStatus.Active) {
        await this.trySyncFile(path);
      }
    }

    this.logger.log('Finished syncing the internal library');
    return JobStatus.Success;
  }

  private async trySyncFile(path: string) {
    try {
      await this.syncFile(path);
    } catch (error: Error | any) {
      this.logger.error(`Unable to sync ${path} with the internal library: ${error}`, error?.stack);
    }
  }

  private async syncFile(path: string) {
    const ownerId = await this.getOwnerId(path);
    if (!ownerId) {
      return;
    }

    const [stats, asset] = await Promise.all([
      this.statFile(path),
      this.assetRepository.getInternalByOriginalPath(path),
    ]);

    if (!stats) {
      if (asset?.status === AssetStatus.Active) {
        await this.trash(asset);
      }
      return;
    }

    await (asset ? this.refresh(asset, stats) : this.import(path, ownerId, stats));
  }

  private async getOwnerId(path: string): Promise<string | undefined> {
    const parts = relative(StorageCore.getBaseFolder(StorageFolder.Library), path).split(sep);
    if (parts.length < 2 || parts[0] === '..' || parts.some((part) => part.startsWith('.'))) {
      return;
    }

    if (!mimeTypes.isAsset(path)) {
      return;
    }

    if (!this.owners.has(parts[0])) {
      await this.refreshOwners();
    }

    return this.owners.get(parts[0]);
  }

  private async refreshOwners() {
    const users = await this.userRepository.getList();
    this.owners = new Map(users.map((user) => [user.storageLabel || user.id, user.id]));
  }

  private async statFile(path: string): Promise<Stats | undefined> {
    try {
      const stats = await this.storageRepository.stat(path);
      return stats.isFile() ? stats : undefined;
    } catch {
      return undefined;
    }
  }

  private async import(path: string, ownerId: string, stats: Stats) {
    const checksum = await this.cryptoRepository.hashFile(path);
    const match = await this.assetRepository.getByChecksum({ ownerId, checksum });
    if (match && match.status !== AssetStatus.Deleted) {
      if (await this.storageRepository.checkFileExists(match.originalPath)) {
        this.logger.log(`${path} is a copy of asset ${match.id} (${match.originalPath}), not importing it`);
        return;
      }

      await this.assetRepository.update({ id: match.id, originalPath: path, originalFileName: basename(path) });
      if (match.status === AssetStatus.Trashed) {
        await this.restore(match);
      }
      await this.jobRepository.queue({ name: JobName.SidecarCheck, data: { id: match.id } });
      this.logger.log(`Asset ${match.id} moved from ${match.originalPath} to ${path}`);
      return;
    }

    try {
      const asset = await this.assetRepository.create({
        ownerId,
        libraryId: null,
        checksum,
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
        originalPath: path,
        fileCreatedAt: stats.mtime,
        fileModifiedAt: stats.mtime,
        localDateTime: stats.mtime,
        type: mimeTypes.assetType(path),
        visibility: AssetVisibility.Timeline,
        originalFileName: basename(path),
      });

      await this.assetRepository.upsertExif({
        exif: { assetId: asset.id, fileSizeInByte: stats.size },
        lockedPropertiesBehavior: 'override',
      });
      await this.userRepository.updateUsage(ownerId, stats.size);
      await this.eventRepository.emit('AssetCreate', { asset: { id: asset.id, ownerId } });
      await this.jobRepository.queue({ name: JobName.SidecarCheck, data: { id: asset.id, source: 'upload' } });
      this.logger.log(`Imported ${path} as asset ${asset.id}`);
    } catch (error) {
      if (isAssetChecksumConstraint(error)) {
        this.logger.log(`${path} duplicates an existing asset, not importing it`);
        return;
      }
      throw error;
    }
  }

  private async refresh(asset: SyncedAsset, stats: Stats) {
    const isRestored = asset.status === AssetStatus.Trashed;
    if (isRestored) {
      const isTrashedFromImmich = !asset.deletedAt || stats.ctime <= asset.deletedAt;
      if (isTrashedFromImmich) {
        return;
      }
      await this.restore(asset);
    }

    const isUnchanged = stats.mtime.valueOf() === asset.fileModifiedAt.valueOf() && stats.size === asset.fileSizeInByte;
    const checksum = isUnchanged ? asset.checksum : await this.cryptoRepository.hashFile(asset.originalPath);
    if (checksum.equals(asset.checksum)) {
      if (!isUnchanged) {
        await this.assetRepository.update({ id: asset.id, fileModifiedAt: stats.mtime });
      }
      if (isRestored) {
        await this.jobRepository.queue({ name: JobName.SidecarCheck, data: { id: asset.id } });
      }
      return;
    }

    try {
      await this.assetRepository.update({ id: asset.id, checksum, fileModifiedAt: stats.mtime });
    } catch (error) {
      if (isAssetChecksumConstraint(error)) {
        this.logger.warn(`${asset.originalPath} now has the content of another asset, leaving asset ${asset.id} as is`);
        return;
      }
      throw error;
    }

    await this.assetRepository.upsertExif({
      exif: { assetId: asset.id, fileSizeInByte: stats.size },
      lockedPropertiesBehavior: 'override',
    });
    await this.userRepository.updateUsage(asset.ownerId, stats.size - (asset.fileSizeInByte ?? 0));
    await this.jobRepository.queue({ name: JobName.SidecarCheck, data: { id: asset.id, source: 'upload' } });
    this.logger.log(`Asset ${asset.id} changed on disk (${asset.originalPath})`);
  }

  private async trash(asset: SyncedAsset) {
    await this.assetRepository.updateAll([asset.id], { deletedAt: new Date(), status: AssetStatus.Trashed });
    await this.keepOtherLivePhotoHalf(asset);
    this.resourceRepository.send({
      userIds: [asset.ownerId],
      changed: [Resource.assets(), ...ASSET_VISIBILITY_DEPENDENT_PATHS],
    });
    await this.eventRepository.emit('AssetTrashAll', { assetIds: [asset.id], userId: asset.ownerId });
    this.logger.log(`Asset ${asset.id} trashed, ${asset.originalPath} is gone`);
  }

  private async keepOtherLivePhotoHalf(asset: SyncedAsset) {
    if (asset.visibility === AssetVisibility.Hidden) {
      await this.assetRepository.detachLivePhotoVideo(asset.id);
      return;
    }

    if (!asset.livePhotoVideoId) {
      return;
    }

    const motion = await this.assetRepository.getById(asset.livePhotoVideoId);
    if (!motion || StorageCore.isAndroidMotionPath(motion.originalPath)) {
      return;
    }

    await this.assetRepository.update({ id: asset.id, livePhotoVideoId: null });
    await this.assetRepository.update({ id: motion.id, visibility: AssetVisibility.Timeline });
    await this.eventRepository.emit('AssetShow', { assetId: motion.id, userId: motion.ownerId });
  }

  private async restore(asset: { id: string; ownerId: string }) {
    await this.assetRepository.updateAll([asset.id], { deletedAt: null, status: AssetStatus.Active });
    this.resourceRepository.send({
      userIds: [asset.ownerId],
      changed: [Resource.assets(), ...ASSET_VISIBILITY_DEPENDENT_PATHS],
    });
    await this.eventRepository.emit('AssetRestoreAll', { assetIds: [asset.id], userId: asset.ownerId });
    this.logger.log(`Asset ${asset.id} restored, its file is back`);
  }
}
