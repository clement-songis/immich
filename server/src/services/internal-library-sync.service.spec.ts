import { Stats } from 'node:fs';
import { SystemConfig, defaults } from 'src/dtos/config.dto.js';
import { AssetStatus, AssetVisibility, ImmichWorker, JobName, JobStatus } from 'src/enum.js';
import {
  INTERNAL_LIBRARY_MOVE_GRACE_PERIOD_MS,
  InternalLibrarySyncService,
} from 'src/services/internal-library-sync.service.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { getForAsset } from 'test/mappers.js';
import { makeMockWatcher } from 'test/repositories/storage.repository.mock.js';
import { ServiceMocks, makeStream, newTestService } from 'test/utils.js';

const user = UserFactory.create({ storageLabel: 'alice' });
const root = '/data/library/alice';
const checksum = Buffer.from('checksum');
const enabled = { library: { internalSync: { enabled: true } } };
const withSync = { ...defaults, library: { ...defaults.library, internalSync: { enabled: true } } } as SystemConfig;

const newStats = ({ size = 100, mtime = new Date(1000), ctime = new Date(1000) } = {}) =>
  ({ isFile: () => true, size, mtime, ctime }) as Stats;

const newSyncedAsset = (
  dto: Partial<{
    originalPath: string;
    status: AssetStatus;
    deletedAt: Date | null;
    fileModifiedAt: Date;
    livePhotoVideoId: string | null;
    visibility: AssetVisibility;
    fileSizeInByte: number | null;
  }> = {},
) => ({
  id: 'asset-id',
  ownerId: user.id,
  originalPath: `${root}/2024/IMG_1.jpg`,
  checksum,
  status: AssetStatus.Active,
  deletedAt: null,
  fileModifiedAt: new Date(1000),
  livePhotoVideoId: null,
  visibility: AssetVisibility.Timeline,
  fileSizeInByte: 100,
  ...dto,
});

describe(InternalLibrarySyncService.name, () => {
  let sut: InternalLibrarySyncService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(InternalLibrarySyncService));

    mocks.database.tryLock.mockResolvedValue(true);
    mocks.config.getWorker.mockReturnValue(ImmichWorker.Microservices);
    mocks.user.getList.mockResolvedValue([user]);
    mocks.storage.stat.mockRejectedValue(new Error('ENOENT'));
    mocks.storage.checkFileExists.mockResolvedValue(false);
    mocks.crypto.hashFile.mockResolvedValue(checksum);
  });

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  describe('onConfigInit', () => {
    it('should not watch when the feature is disabled', async () => {
      await sut.onConfigInit({ newConfig: defaults });

      expect(mocks.storage.watch).not.toHaveBeenCalled();
    });

    it('should not watch when another instance holds the lock', async () => {
      mocks.database.tryLock.mockResolvedValue(false);

      await sut.onConfigInit({ newConfig: withSync });

      expect(mocks.storage.watch).not.toHaveBeenCalled();
    });

    it('should watch the library folder and catch up with the disk', async () => {
      await sut.onConfigInit({ newConfig: withSync });

      expect(mocks.storage.watch).toHaveBeenCalledWith(['/data/library'], expect.anything(), expect.anything());
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.InternalLibrarySync });
    });

    it('should queue file events, delaying unlinks', async () => {
      mocks.storage.watch.mockImplementation(
        makeMockWatcher({
          items: [
            { event: 'add', value: `${root}/new.jpg` },
            { event: 'change', value: `${root}/changed.mp4` },
            { event: 'unlink', value: `${root}/gone.heic` },
          ],
        }),
      );

      await sut.onConfigInit({ newConfig: withSync });

      expect(mocks.job.queue.mock.calls).toEqual([
        [{ name: JobName.InternalLibrarySyncFiles, data: { paths: [`${root}/new.jpg`], delay: undefined } }],
        [{ name: JobName.InternalLibrarySyncFiles, data: { paths: [`${root}/changed.mp4`], delay: undefined } }],
        [
          {
            name: JobName.InternalLibrarySyncFiles,
            data: { paths: [`${root}/gone.heic`], delay: INTERNAL_LIBRARY_MOVE_GRACE_PERIOD_MS },
          },
        ],
        [{ name: JobName.InternalLibrarySync }],
      ]);
    });

    it('should ignore hidden and unsupported files', async () => {
      mocks.storage.watch.mockImplementation(
        makeMockWatcher({
          items: [
            { event: 'add', value: `${root}/.hidden.jpg` },
            { event: 'add', value: `${root}/.thumbnails/IMG_1.jpg` },
            { event: 'add', value: `${root}/notes.txt` },
          ],
        }),
      );

      await sut.onConfigInit({ newConfig: withSync });

      expect(mocks.job.queue.mock.calls).toEqual([[{ name: JobName.InternalLibrarySync }]]);
    });
  });

  describe('onConfigUpdate', () => {
    it('should start and stop watching', async () => {
      const close = vitest.fn().mockResolvedValue(undefined);
      mocks.storage.watch.mockImplementation(makeMockWatcher({ close }));
      await sut.onConfigInit({ newConfig: defaults });

      await sut.onConfigUpdate({ oldConfig: defaults, newConfig: withSync });
      expect(mocks.storage.watch).toHaveBeenCalledTimes(1);

      await sut.onConfigUpdate({ oldConfig: withSync, newConfig: defaults });
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('should do nothing without the lock', async () => {
      mocks.database.tryLock.mockResolvedValue(false);
      await sut.onConfigInit({ newConfig: defaults });

      await sut.onConfigUpdate({ oldConfig: defaults, newConfig: withSync });

      expect(mocks.storage.watch).not.toHaveBeenCalled();
    });
  });

  describe('handleSyncFiles', () => {
    it.each([
      { name: 'directly in the library folder', path: '/data/library/IMG_1.jpg' },
      { name: 'of an unknown user', path: '/data/library/bob/IMG_1.jpg' },
      { name: 'in a hidden folder', path: `${root}/.trash/IMG_1.jpg` },
      { name: 'not a photo or video', path: `${root}/notes.txt` },
    ])('should skip a file $name', async ({ path }) => {
      await expect(sut.handleSyncFiles({ paths: [path] })).resolves.toBe(JobStatus.Success);

      expect(mocks.asset.getInternalByOriginalPath).not.toHaveBeenCalled();
      expect(mocks.asset.create).not.toHaveBeenCalled();
    });

    it('should import a new file', async () => {
      const path = `${root}/2024/IMG_1.jpg`;
      const asset = AssetFactory.create({ ownerId: user.id, originalPath: path });
      mocks.storage.stat.mockResolvedValue(newStats({ size: 42 }));
      mocks.asset.create.mockResolvedValue(asset);

      await sut.handleSyncFiles({ paths: [path] });

      expect(mocks.asset.create).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: user.id, libraryId: null, checksum, originalPath: path }),
      );
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith({
        exif: { assetId: asset.id, fileSizeInByte: 42 },
        lockedPropertiesBehavior: 'override',
      });
      expect(mocks.user.updateUsage).toHaveBeenCalledWith(user.id, 42);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SidecarCheck,
        data: { id: asset.id, source: 'upload' },
      });
    });

    it('should carry on with the next file when one cannot be read', async () => {
      const asset = AssetFactory.create({ ownerId: user.id, originalPath: `${root}/ok.jpg` });
      mocks.storage.stat.mockResolvedValue(newStats());
      mocks.crypto.hashFile.mockRejectedValueOnce(new Error('EACCES')).mockResolvedValue(checksum);
      mocks.asset.create.mockResolvedValue(asset);

      await expect(sut.handleSyncFiles({ paths: [`${root}/denied.jpg`, `${root}/ok.jpg`] })).resolves.toBe(
        JobStatus.Success,
      );

      expect(mocks.asset.create).toHaveBeenCalledTimes(1);
      expect(mocks.asset.create).toHaveBeenCalledWith(expect.objectContaining({ originalPath: `${root}/ok.jpg` }));
    });

    it('should not fail when another job imported the same content first', async () => {
      mocks.storage.stat.mockResolvedValue(newStats());
      mocks.asset.create.mockRejectedValue({ constraint_name: 'UQ_assets_owner_checksum' });

      await expect(sut.handleSyncFiles({ paths: [`${root}/IMG_1.jpg`] })).resolves.toBe(JobStatus.Success);

      expect(mocks.user.updateUsage).not.toHaveBeenCalled();
    });

    it('should relink a moved file to its asset', async () => {
      const asset = AssetFactory.create({ ownerId: user.id, originalPath: `${root}/old/IMG_1.jpg`, checksum });
      mocks.storage.stat.mockResolvedValue(newStats());
      mocks.asset.getByChecksum.mockResolvedValue(asset);

      await sut.handleSyncFiles({ paths: [`${root}/new/IMG_1.jpg`] });

      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        originalPath: `${root}/new/IMG_1.jpg`,
        originalFileName: 'IMG_1.jpg',
      });
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.SidecarCheck, data: { id: asset.id } });
    });

    it('should restore an asset that was trashed before its moved file was seen', async () => {
      const asset = AssetFactory.create({
        ownerId: user.id,
        originalPath: `${root}/old/IMG_1.jpg`,
        status: AssetStatus.Trashed,
        deletedAt: new Date(),
      });
      mocks.storage.stat.mockResolvedValue(newStats());
      mocks.asset.getByChecksum.mockResolvedValue(asset);

      await sut.handleSyncFiles({ paths: [`${root}/new/IMG_1.jpg`] });

      expect(mocks.asset.updateAll).toHaveBeenCalledWith([asset.id], { deletedAt: null, status: AssetStatus.Active });
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetRestoreAll', { assetIds: [asset.id], userId: user.id });
    });

    it('should not import a copy of an asset whose file is still there', async () => {
      const asset = AssetFactory.create({ ownerId: user.id, originalPath: `${root}/IMG_1.jpg` });
      mocks.storage.stat.mockResolvedValue(newStats());
      mocks.asset.getByChecksum.mockResolvedValue(asset);
      mocks.storage.checkFileExists.mockResolvedValue(true);

      await sut.handleSyncFiles({ paths: [`${root}/IMG_1 (copy).jpg`] });

      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.asset.create).not.toHaveBeenCalled();
    });

    it('should leave an unchanged file alone', async () => {
      mocks.storage.stat.mockResolvedValue(newStats());
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(newSyncedAsset());

      await sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.jpg`] });

      expect(mocks.crypto.hashFile).not.toHaveBeenCalled();
      expect(mocks.asset.update).not.toHaveBeenCalled();
    });

    it('should only record the new modification time when the content did not change', async () => {
      mocks.storage.stat.mockResolvedValue(newStats({ mtime: new Date(2000) }));
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(newSyncedAsset());

      await sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.jpg`] });

      expect(mocks.asset.update).toHaveBeenCalledWith({ id: 'asset-id', fileModifiedAt: new Date(2000) });
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('should refresh an asset whose file changed', async () => {
      const newChecksum = Buffer.from('new checksum');
      mocks.storage.stat.mockResolvedValue(newStats({ size: 150, mtime: new Date(2000) }));
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(newSyncedAsset());
      mocks.crypto.hashFile.mockResolvedValue(newChecksum);

      await sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.jpg`] });

      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: 'asset-id',
        checksum: newChecksum,
        fileModifiedAt: new Date(2000),
      });
      expect(mocks.user.updateUsage).toHaveBeenCalledWith(user.id, 50);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SidecarCheck,
        data: { id: 'asset-id', source: 'upload' },
      });
    });

    it('should keep an asset as is when its file now has the content of another asset', async () => {
      mocks.storage.stat.mockResolvedValue(newStats({ size: 150 }));
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(newSyncedAsset());
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('other'));
      mocks.asset.update.mockRejectedValue({ constraint_name: 'UQ_assets_owner_checksum' });

      await expect(sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.jpg`] })).resolves.toBe(JobStatus.Success);

      expect(mocks.user.updateUsage).not.toHaveBeenCalled();
    });

    it('should keep an asset trashed from Immich in the trash', async () => {
      mocks.storage.stat.mockResolvedValue(newStats({ ctime: new Date(1000) }));
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(
        newSyncedAsset({ status: AssetStatus.Trashed, deletedAt: new Date(5000) }),
      );

      await sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.jpg`] });

      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    });

    it('should restore a trashed asset when its file comes back', async () => {
      mocks.storage.stat.mockResolvedValue(newStats({ ctime: new Date(9000) }));
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(
        newSyncedAsset({ status: AssetStatus.Trashed, deletedAt: new Date(5000) }),
      );

      await sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.jpg`] });

      expect(mocks.asset.updateAll).toHaveBeenCalledWith(['asset-id'], { deletedAt: null, status: AssetStatus.Active });
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.SidecarCheck, data: { id: 'asset-id' } });
    });

    it('should trash an asset whose file is gone', async () => {
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(newSyncedAsset());

      await sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.jpg`] });

      expect(mocks.asset.updateAll).toHaveBeenCalledWith(['asset-id'], {
        deletedAt: expect.any(Date),
        status: AssetStatus.Trashed,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetTrashAll', { assetIds: ['asset-id'], userId: user.id });
    });

    it('should not trash an asset again', async () => {
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(newSyncedAsset({ status: AssetStatus.Trashed }));

      await sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.jpg`] });

      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    });

    it('should keep the motion part of a live photo when only the still is gone', async () => {
      const motion = AssetFactory.create({
        ownerId: user.id,
        originalPath: `${root}/2024/IMG_1.mov`,
        visibility: AssetVisibility.Hidden,
      });
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(newSyncedAsset({ livePhotoVideoId: motion.id }));
      mocks.asset.getById.mockResolvedValue(getForAsset(motion));

      await sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.jpg`] });

      expect(mocks.asset.update).toHaveBeenCalledWith({ id: 'asset-id', livePhotoVideoId: null });
      expect(mocks.asset.update).toHaveBeenCalledWith({ id: motion.id, visibility: AssetVisibility.Timeline });
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetShow', { assetId: motion.id, userId: user.id });
    });

    it('should leave an Android motion part attached to its still', async () => {
      const motion = AssetFactory.create({ originalPath: '/data/encoded-video/user/ab/cd/motion.mp4' });
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(newSyncedAsset({ livePhotoVideoId: motion.id }));
      mocks.asset.getById.mockResolvedValue(getForAsset(motion));

      await sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.jpg`] });

      expect(mocks.asset.update).not.toHaveBeenCalled();
    });

    it('should detach the still of a live photo when only the motion part is gone', async () => {
      mocks.asset.getInternalByOriginalPath.mockResolvedValue(
        newSyncedAsset({ originalPath: `${root}/2024/IMG_1.mov`, visibility: AssetVisibility.Hidden }),
      );

      await sut.handleSyncFiles({ paths: [`${root}/2024/IMG_1.mov`] });

      expect(mocks.asset.detachLivePhotoVideo).toHaveBeenCalledWith('asset-id');
    });
  });

  describe('handleSync', () => {
    it('should skip when the feature is disabled', async () => {
      await expect(sut.handleSync()).resolves.toBe(JobStatus.Skipped);

      expect(mocks.storage.walk).not.toHaveBeenCalled();
    });

    it('should import new files before trashing the assets whose file is missing', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      mocks.asset.streamInternalUnderPath.mockReturnValue(
        makeStream([
          { originalPath: `${root}/kept.jpg`, status: AssetStatus.Active, fileModifiedAt: new Date(1000) },
          { originalPath: `${root}/edited.jpg`, status: AssetStatus.Active, fileModifiedAt: new Date(1000) },
          { originalPath: `${root}/moved.jpg`, status: AssetStatus.Active, fileModifiedAt: new Date(1000) },
          { originalPath: `${root}/trashed.jpg`, status: AssetStatus.Trashed, fileModifiedAt: new Date(1000) },
          { originalPath: `${root}/gone.jpg`, status: AssetStatus.Trashed, fileModifiedAt: new Date(1000) },
        ]) as any,
      );
      mocks.storage.walk.mockReturnValue(
        makeStream([[`${root}/edited.jpg`, `${root}/kept.jpg`, `${root}/new/moved.jpg`, `${root}/trashed.jpg`]]),
      );
      mocks.storage.stat.mockImplementation((path) =>
        Promise.resolve(newStats({ mtime: new Date(path === `${root}/edited.jpg` ? 2000 : 1000) })),
      );
      const synced: string[] = [];
      mocks.asset.getInternalByOriginalPath.mockImplementation((path) => {
        synced.push(path);
        return Promise.resolve(undefined);
      });

      await expect(sut.handleSync()).resolves.toBe(JobStatus.Success);

      expect(mocks.asset.streamInternalUnderPath).toHaveBeenCalledWith('/data/library');
      expect(synced).toEqual([
        `${root}/edited.jpg`,
        `${root}/new/moved.jpg`,
        `${root}/trashed.jpg`,
        `${root}/moved.jpg`,
      ]);
    });
  });
});
