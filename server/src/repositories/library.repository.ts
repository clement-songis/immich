import { Injectable } from '@nestjs/common';
import { sql, type Insertable, type Kysely, type Updateable } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { LibraryStatsResponseDto } from 'src/dtos/library.dto.js';
import { AssetStatus, AssetType, AssetVisibility } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { AssetContentHashTable } from 'src/schema/tables/asset-content-hash.table.js';
import { LibraryTable } from 'src/schema/tables/library.table.js';
import { anyUuid } from 'src/utils/database.js';

export type RelinkAssetOptions = {
  id: string;
  libraryId: string;
  fromPath: string;
  originalPath: string;
  originalFileName: string;
  checksum: Buffer;
  fileModifiedAt: Date;
};

@Injectable()
export class LibraryRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [DummyValue.UUID] })
  get(id: string, withDeleted = false) {
    return this.db
      .selectFrom('library')
      .selectAll('library')
      .where('library.id', '=', id)
      .$if(!withDeleted, (qb) => qb.where('library.deletedAt', 'is', null))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [] })
  getAll(withDeleted = false) {
    return this.db
      .selectFrom('library')
      .selectAll('library')
      .orderBy('createdAt', 'asc')
      .$if(!withDeleted, (qb) => qb.where('library.deletedAt', 'is', null))
      .execute();
  }

  @GenerateSql()
  getAllDeleted() {
    return this.db
      .selectFrom('library')
      .selectAll('library')
      .where('library.deletedAt', 'is not', null)
      .orderBy('createdAt', 'asc')
      .execute();
  }

  create(library: Insertable<LibraryTable>) {
    return this.db.insertInto('library').values(library).returningAll().executeTakeFirstOrThrow();
  }

  async delete(id: string) {
    await this.db.deleteFrom('library').where('library.id', '=', id).execute();
  }

  async softDelete(id: string) {
    await this.db.updateTable('library').set({ deletedAt: new Date() }).where('library.id', '=', id).execute();
  }

  update(id: string, library: Updateable<LibraryTable>) {
    return this.db
      .updateTable('library')
      .set(library)
      .where('library.id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getStatistics(id: string): Promise<LibraryStatsResponseDto | undefined> {
    const stats = await this.db
      .selectFrom('library')
      .innerJoin('asset', 'asset.libraryId', 'library.id')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select((eb) =>
        eb.fn
          .countAll<number>()
          .filterWhere((eb) =>
            eb.and([eb('asset.type', '=', AssetType.Image), eb('asset.visibility', '!=', AssetVisibility.Hidden)]),
          )
          .as('photos'),
      )
      .select((eb) =>
        eb.fn
          .countAll<number>()
          .filterWhere((eb) =>
            eb.and([eb('asset.type', '=', AssetType.Video), eb('asset.visibility', '!=', AssetVisibility.Hidden)]),
          )
          .as('videos'),
      )
      .select((eb) => eb.fn.coalesce((eb) => eb.fn.sum('asset_exif.fileSizeInByte'), eb.lit(0)).as('usage'))
      .where('asset.deletedAt', 'is', null)
      .groupBy('library.id')
      .where('library.id', '=', id)
      .executeTakeFirst();

    // possibly a new library with 0 assets
    if (!stats) {
      const zero = sql<number>`0::int`;
      return this.db
        .selectFrom('library')
        .select(zero.as('photos'))
        .select(zero.as('videos'))
        .select(zero.as('usage'))
        .select(zero.as('total'))
        .where('library.id', '=', id)
        .executeTakeFirst();
    }

    return {
      photos: stats.photos,
      videos: stats.videos,
      usage: stats.usage,
      total: stats.photos + stats.videos,
    };
  }

  streamAssetIds(libraryId: string) {
    return this.db.selectFrom('asset').select(['id']).where('libraryId', '=', libraryId).stream();
  }

  @GenerateSql({ params: [DummyValue.UUID], stream: true })
  streamAssetIdsWithoutContentHash(libraryId: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_content_hash', 'asset_content_hash.assetId', 'asset.id')
      .select('asset.id')
      .where('asset.libraryId', '=', libraryId)
      .where('asset.isExternal', '=', true)
      .where('asset.isOffline', '=', false)
      .where('asset.status', '!=', AssetStatus.Deleted)
      .where((eb) =>
        eb.or([
          eb('asset_content_hash.assetId', 'is', null),
          eb('asset_content_hash.fileModifiedAt', '!=', eb.ref('asset.fileModifiedAt')),
        ]),
      )
      .stream();
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  getAssetsToHash(ids: string[]) {
    return this.db
      .selectFrom('asset')
      .select(['id', 'originalPath'])
      .where('id', '=', anyUuid(ids))
      .where('isExternal', '=', true)
      .where('isOffline', '=', false)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.NUMBER]] })
  getMoveCandidates(libraryId: string, fileSizes: number[]) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_content_hash', 'asset_content_hash.assetId', 'asset.id')
      .select(['asset.id', 'asset.originalPath', 'asset_content_hash.checksum', 'asset_content_hash.fileSize'])
      .where('asset.libraryId', '=', libraryId)
      .where('asset.isExternal', '=', true)
      .where('asset.status', '!=', AssetStatus.Deleted)
      .whereRef('asset_content_hash.fileModifiedAt', '=', 'asset.fileModifiedAt')
      .where('asset_content_hash.fileSize', 'in', fileSizes)
      .orderBy('asset.isOffline', 'desc')
      .orderBy('asset.originalPath')
      .execute();
  }

  @GenerateSql({
    params: [
      {
        id: DummyValue.UUID,
        libraryId: DummyValue.UUID,
        fromPath: DummyValue.STRING,
        originalPath: DummyValue.STRING,
        originalFileName: DummyValue.STRING,
        checksum: DummyValue.BUFFER,
        fileModifiedAt: DummyValue.DATE,
      },
    ],
  })
  async relinkAsset({ id, libraryId, fromPath, ...values }: RelinkAssetOptions): Promise<boolean> {
    const relinked = await this.db
      .updateTable('asset')
      .set((eb) => ({
        ...values,
        isOffline: false,
        deletedAt: eb.case().when('status', '=', sql.lit(AssetStatus.Trashed)).then(eb.ref('deletedAt')).end(),
      }))
      .where('id', '=', id)
      .where('libraryId', '=', libraryId)
      .where('originalPath', '=', fromPath)
      .where('status', '!=', AssetStatus.Deleted)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset as existing')
              .select('existing.id')
              .where('existing.libraryId', '=', libraryId)
              .where('existing.originalPath', '=', values.originalPath),
          ),
        ),
      )
      .returning('id')
      .executeTakeFirst();
    return relinked !== undefined;
  }

  async upsertContentHashes(hashes: Insertable<AssetContentHashTable>[]) {
    if (hashes.length === 0) {
      return;
    }

    await this.db
      .insertInto('asset_content_hash')
      .values(hashes)
      .onConflict((oc) =>
        oc.column('assetId').doUpdateSet((eb) => ({
          checksum: eb.ref('excluded.checksum'),
          fileSize: eb.ref('excluded.fileSize'),
          fileModifiedAt: eb.ref('excluded.fileModifiedAt'),
        })),
      )
      .execute();
  }
}
