import { Column, ForeignKeyColumn, Index, Table, type Int8, type Timestamp } from '@immich/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

@Table('asset_content_hash')
@Index({ columns: ['fileSize'] })
export class AssetContentHashTable {
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', primary: true })
  assetId!: string;

  @Column({ type: 'bytea' })
  checksum!: Buffer;

  @Column({ type: 'bigint' })
  fileSize!: Int8;

  @Column({ type: 'timestamp with time zone' })
  fileModifiedAt!: Timestamp;
}
